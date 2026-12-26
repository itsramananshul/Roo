import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CATALOG,
  claudeCode,
  codex,
  goose,
  opencode,
  zed,
} from '../../src/_catalog/client-configs'
import { disconnect, link } from '../../src/api'
import { getEmitter } from '../../src/emitters/index'
import { splice } from '../../src/emitters/keep'
import type { AgentId, McpServerSpec } from '../../src/types'

const PORT_A = 'http://127.0.0.1:9100/mcp'
const PORT_B = 'http://127.0.0.1:9777/mcp'

const http = (url: string): McpServerSpec => ({ transport: 'http', url })
const stdio = (url: string): McpServerSpec => ({
  transport: 'stdio',
  command: 'npx',
  args: ['mcp-remote', url],
})

const lines = (...all: string[]) => `${all.join('\n')}\n`

/** Settings as people write them, with `block` as the list of servers. */
const JSON_FILES = (block: string): Record<string, string> => ({
  comments: lines(
    '// top',
    '{',
    '  // theme',
    '  "theme": "dark", // why',
    '',
    '',
    '  /* servers */',
    `  "${block}": {`,
    '    // mine',
    '    "mine": { "command": "x", "args": [ "a","b" ] } // end',
    '    // "old": { "command": "y" }',
    '  },',
    '  "z": [1,2,',
    '    3]',
    '}',
    '// bottom',
  ),
  tabs: `{\n\t"${block}": {\n\t\t"mine": {"command":"x"}\n\t},\n\t"a": 1\n}`,
  'four spaces': `{\n    "a":1,\n    "${block}": {\n        "mine": {"command": "x"}\n    }\n}\n`,
  'one line': `{"${block}":{"mine":{"command":"x"}},"b":[1, 2]}`,
  'one spaced line': `{ "${block}": { "mine": { "command": "x" } } }\n`,
  'Windows line ends': `{\r\n  "${block}": {\r\n    "mine": { "command": "x" }\r\n  }\r\n}\r\n`,
  'comma after the last entry': `{\n  "${block}": {\n    "mine": { "command": "x" }, // last\n  },\n}\n`,
  'comma on its own line': `{\n  "${block}": {\n    "mine": 1 // one\n    , "b": 2 /* two */\n  }\n}\n`,
  'empty block': `{\n  "a": 1,\n  "${block}": {}\n}\n`,
  'block with only a comment': `{\n  "${block}": {\n    // nothing yet\n  }\n}\n`,
  'byte order mark': `\uFEFF{\n  "${block}": {\n    "mine": {}\n  }\n}\n`,
})

const TOML_FILES = (block: string): Record<string, string> => ({
  comments: lines(
    '# top',
    'model = "x" # why',
    '',
    '',
    `[${block}.mine]  # mine`,
    "command = 'x'",
    'args = [ "a", # one',
    '  "b", ]',
    '',
    '# after',
    '[profiles."a.b"]',
    'n = 1_000',
    '# bottom',
  ),
  'Windows line ends': `# top\r\nmodel = "x"\r\n\r\n[${block}.mine]\r\ncommand = "x"\r\n`,
  'no block, no last line end': 'model = "x" # t',
  'text that looks like tables': lines(
    'a = """',
    `[${block}.Roo]`,
    'url = "no" """',
    "b = '''",
    `[${block}.Roo]''' # c`,
    `c = [ "[${block}.Roo]", "]", '#' ]`,
    'd = { x = "}", y = [ 1, 2 ] }',
    'e = 1979-05-27T07:32:00Z',
    '[[list]]',
    'f = 0xFF',
    '[[list]]',
  ),
  'dotted names': `${block}.mine.command = "x"\n${block}."m n".command = "y"\n`,
  'byte order mark': `\uFEFFmodel = "x"\n\n[${block}.mine]\ncommand = "x"\n`,
  'blank lines at the end': `model = "x"\n\n\n`,
})

const YAML_FILES = (block: string): Record<string, string> => ({
  comments: lines(
    '# top',
    'MODE: auto   # why',
    '',
    '',
    `${block}:`,
    '  # mine',
    '  mine:',
    "    cmd: 'x'",
    '    args: [ a,  "b" ] # end',
    '  # old:',
    '',
    '# after',
    'z: "1"',
    '# bottom',
  ),
  'four spaces': `${block}:\n    mine:\n        cmd: x\n        args:\n        - a\n        - b\nz: 1\n`,
  'Windows line ends': `a: 1\r\n${block}:\r\n  mine:\r\n    cmd: x\r\nz: 1\r\n`,
  'long lines': `d: ${'a long line '.repeat(20)}end\n${block}:\n  mine: {cmd: x}\n`,
  'text block last': `${block}:\n  mine:\n    text: |+\n      one\n        two\n\nz: 1\n`,
  'no block, no last line end': 'a:    1\nb:   [1,2]',
  'document marks': `---\na: 1\n${block}:\n  mine:\n    cmd: x\n...\n`,
  'empty block': `a: 1\n${block}: {}\nz: 1\n`,
  'block in brackets': `${block}: {mine: {cmd: "x"}}\n`,
  'byte order mark': `\uFEFF${block}:\n  mine:\n    cmd: x\n`,
})

const FILES = {
  json: JSON_FILES,
  jsonc: JSON_FILES,
  toml: TOML_FILES,
  yaml: YAML_FILES,
}

/** True when `part` is `whole` with some characters left out. */
function isLeftOf(part: string, whole: string): boolean {
  let at = 0
  for (const char of whole) if (char === part[at]) at++
  return at === part.length
}

describe('connecting and disconnecting keeps the rest of the file', () => {
  for (const client of CATALOG) {
    const spec = client.http ? http : stdio
    const emitter = getEmitter(client)
    const name = client.stdio.keyTransform ? 'roo' : 'Roo'
    const files = FILES[client.format](client.stdio.topLevelKey)
    for (const [title, raw] of Object.entries(files)) {
      test(`${client.id}: ${title}`, () => {
        const others = emitter.read(raw)

        const added = emitter.add(raw, 'Roo', spec(PORT_A))
        expect(emitter.read(added)).toEqual([...others, name])
        expect(isLeftOf(raw, added)).toBe(true)

        // Another port changes the port and nothing else.
        const moved = emitter.add(added, 'Roo', spec(PORT_B))
        expect(moved).toBe(added.replace(PORT_A, PORT_B))
        expect(emitter.add(moved, 'Roo', spec(PORT_B))).toBe(moved)

        expect(emitter.remove(moved, 'Roo')).toBe(raw)
        expect(emitter.remove(raw, 'Roo')).toBe(raw)
      })
    }
  }
})

describe('JSON settings', () => {
  const emitter = getEmitter(opencode)

  test('a comment stays beside the entry it is about', () => {
    const raw = '{\n  "mcp": {\n    "mine": {} // mine\n  }\n}\n'
    expect(emitter.add(raw, 'Roo', http(PORT_A))).toBe(
      lines(
        '{',
        '  "mcp": {',
        '    "mine": {}, // mine',
        '    "Roo": {',
        `      "url": "${PORT_A}",`,
        '      "enabled": true,',
        '      "type": "remote"',
        '    }',
        '  }',
        '}',
      ),
    )
  })

  test('an entry between others goes, their comments stay', () => {
    const raw =
      '{"mcp": {\n  "a": 1, // a\n  "Roo": {"url": "x"},\n  // b\n  "b": 2\n}}'
    expect(emitter.remove(raw, 'Roo')).toBe(
      '{"mcp": {\n  "a": 1, // a\n  // b\n  "b": 2\n}}',
    )
    const inline = '{"mcp":{"Roo":{},/* b */"b":2}}'
    expect(emitter.remove(inline, 'Roo')).toBe('{"mcp":{/* b */"b":2}}')
  })

  test('a comment before the comma of the entry stays', () => {
    const raw = '{"mcp": {\n  "Roo": {} // own\n  , "b": 2\n}}'
    expect(emitter.remove(raw, 'Roo')).toBe(
      '{"mcp": {\n   // own\n   "b": 2\n}}',
    )
  })

  test('a file with other keys or only comments gets the block', () => {
    const raw = '{\n  // only\n  "theme": "dark" // t\n}\n'
    const added = emitter.add(raw, 'Roo', http(PORT_A))
    expect(isLeftOf(raw, added)).toBe(true)
    expect(added).toContain('"theme": "dark", // t\n  "mcp": {\n    "Roo": {\n')
    expect(emitter.remove(raw, 'Roo')).toBe(raw)

    const comment = '// nothing here yet\n'
    const first = emitter.add(comment, 'Roo', http(PORT_A))
    expect(first.startsWith(`${comment}{\n`)).toBe(true)
    expect(emitter.read(first)).toEqual(['Roo'])
  })

  test('OpenCode placeholders without quotes stay as they are', () => {
    const raw =
      '{\n  "port": {env:PORT},\n  "mcp": {\n    "x": {file:{env:HOME}/x.json}\n  }\n}\n'
    const added = emitter.add(raw, 'Roo', http(PORT_A))
    expect(isLeftOf(raw, added)).toBe(true)
    expect(emitter.remove(added, 'Roo')).toBe(raw)
  })

  test('an own entry with other fields is written anew, in place', () => {
    const raw =
      '{\n  "mcp": {\n    "Roo": { "command": ["x"] }, // own\n    "b":  2\n  }\n}\n'
    const out = emitter.add(raw, 'Roo', http(PORT_A))
    expect(out).toContain('"type": "remote"\n    }, // own\n    "b":  2\n')
    expect(out).not.toContain('command')
  })
})

describe('TOML settings', () => {
  const emitter = getEmitter(codex)

  test('all tables of the entry go, comments around them stay', () => {
    const raw = lines(
      '# a',
      '[mcp_servers.Roo]',
      'url = "x" # own',
      '',
      '[mcp_servers.Roo.http_headers]',
      'A = "1"',
      '',
      '# b',
      '[mcp_servers.b]',
      'command = "b"',
      '',
      '[mcp_servers."Roo".tools.click]',
      'mode = "ask"',
    )
    expect(emitter.remove(raw, 'Roo')).toBe(
      lines('# a', '', '# b', '[mcp_servers.b]', 'command = "b"'),
    )
  })

  test('an entry written as one line goes, its neighbours stay', () => {
    const raw =
      '[mcp_servers] # all\na = { command = "a" }\nRoo = { url = "x" }\nb.command = "b" # b\n'
    expect(emitter.remove(raw, 'Roo')).toBe(
      '[mcp_servers] # all\na = { command = "a" }\nb.command = "b" # b\n',
    )
  })
})

describe('YAML settings', () => {
  const emitter = getEmitter(goose)

  test('the block stays valid when a comment in it is all that is left', () => {
    const raw = `extensions: # all\n  # mine\n  roo:\n    url: x\nz: 1\n`
    expect(emitter.remove(raw, 'Roo')).toBe(
      'extensions: {} # all\n  # mine\nz: 1\n',
    )
  })

  test('a comment below the block does not join the text above it', () => {
    const raw = 'a: >-\n  text\nextensions:\n  roo:\n    url: x\n\n  # mine\n'
    expect(emitter.remove(raw, 'Roo')).toBe(
      'a: >-\n  text\nextensions: {}\n\n  # mine\n',
    )
  })

  test('a block without a value gets the entry', () => {
    const raw = 'extensions: # all\nz:   1\n'
    expect(emitter.add(raw, 'Roo', http(PORT_A))).toBe(
      `extensions: # all\n  roo:\n    url: ${PORT_A}\n    type: http\nz:   1\n`,
    )
  })
})

describe('what the user or the program added to the entry stays', () => {
  const SWITCHED_OFF = [
    '# Switched off for now:',
    '# [mcp_servers.github]',
    '# command = "gh"',
  ]
  const cases = [
    [
      codex,
      lines(
        '[mcp_servers.Roo] # own',
        `url = "${PORT_A}" # address`,
        'enabled = false',
        'startup_timeout_sec = 10.0',
        '# ask first',
        'disabled_tools = [ "a", # one',
        '  "b" ]',
        '',
        ...SWITCHED_OFF,
        '',
        '[mcp_servers.Roo.tools.click]',
        'approval_mode = "approve"',
        '',
        '[mcp_servers.b]',
        'command = "b"',
        '[mcp_servers.Roo.tools."a b"]',
        'approval_mode = "ask"',
      ),
    ],
    [
      opencode,
      lines(
        '{ "mcp": {',
        '  "Roo": {',
        '    "type": "remote", "enabled": false, // off',
        `    "url": "${PORT_A}",`,
        '    "timeout":   5000',
        '  } } }',
      ),
    ],
    [
      zed,
      `{\n  "context_servers": {\n    "Roo": { "url": "${PORT_A}", "tools": { "a": [1,2] } }\n  }\n}\n`,
    ],
    [
      claudeCode,
      `{"mcpServers":{"Roo":{"type":"http","url":"${PORT_A}","headers":{"X":"1"}}}}`,
    ],
    [
      goose,
      lines(
        'extensions:',
        '  roo:',
        '    enabled: false # off',
        `    url:   '${PORT_A}'`,
        '    # slow',
        '    timeout: 300',
        '    type: http',
        '    available_tools: [ a,  b ]',
      ),
    ],
  ] as const

  for (const [client, raw] of cases) {
    test(`${client.id}: a start changes the address or nothing`, () => {
      const emitter = getEmitter(client)
      expect(emitter.add(raw, 'Roo', http(PORT_A))).toBe(raw)
      expect(emitter.add(raw, 'Roo', http(PORT_B))).toBe(
        raw.replace(PORT_A, PORT_B),
      )
    })
  }

  test('codex: disconnecting takes the tables, not the comments', () => {
    const raw = lines(
      'model = "x"',
      '',
      '[mcp_servers.Roo]',
      `url = "${PORT_A}"`,
      '',
      ...SWITCHED_OFF,
      '',
      '[mcp_servers.Roo.tools.click]',
      'approval_mode = "approve"',
      '',
      '# end',
    )
    expect(getEmitter(codex).remove(raw, 'Roo')).toBe(
      lines('model = "x"', '', ...SWITCHED_OFF, '', '# end'),
    )
  })

  test('codex: comments stay when the entry has to be written anew', () => {
    const raw = lines(
      '[mcp_servers.Roo]',
      'command = "old"',
      ...SWITCHED_OFF,
      '[mcp_servers.Roo.tools.click]',
      'approval_mode = "approve"',
    )
    const out = getEmitter(codex).add(raw, 'Roo', http(PORT_A))
    expect(out).toContain(lines(...SWITCHED_OFF))
    expect(out).toContain('approval_mode = "approve"')
    expect(out).not.toContain('"old"')
  })

  test('claude-code: a missing type is added, the rest stays', () => {
    const raw = `{\n  "mcpServers": {\n    "Roo": {\n      "url": "${PORT_A}", // own\n      "x":  1 // two\n    }\n  }\n}\n`
    expect(getEmitter(claudeCode).add(raw, 'Roo', http(PORT_A))).toBe(
      raw.replace('1 // two\n', '1, // two\n      "type": "http"\n'),
    )
  })

  test('goose: a missing type is added, the rest stays', () => {
    const raw = `extensions:\n  roo:\n    url: ${PORT_A} # own\n    x:   1\nz: 1\n`
    expect(getEmitter(goose).add(raw, 'Roo', http(PORT_A))).toBe(
      raw.replace('x:   1\n', 'x:   1\n    type: http\n'),
    )
  })
})

describe('only the entry can be cut', () => {
  const text = 'a, # note\nROO, b'
  const cut = (offset: number, length: number) =>
    splice(text, [{ offset, length, content: '' }], [[10, 13]])

  test('blanks and commas may go with it', () => {
    expect(cut(9, 6)).toBe('a, # noteb')
  })

  test('a comment or another setting may not', () => {
    expect(() => cut(3, 10)).toThrow()
    expect(() => cut(10, 6)).toThrow()
    expect(() => cut(0, 1)).toThrow()
  })
})

describe('a file that cannot be changed safely is left alone', () => {
  const cases = [
    [opencode, 'cut off', '{\n  "mcp": {\n    "x": {"key": "SECRET"}\n'],
    [opencode, 'block is a list', '{ "mcp": ["SECRET"] }'],
    [opencode, 'block is there twice', '{ "mcp": {}, "mcp": {"SECRET":1} }'],
    [zed, 'not settings', '["SECRET"]'],
    [codex, 'open quote', 'key = "SECRET\n'],
    [codex, 'block on one line', 'mcp_servers = { a = { k = "SECRET" } }\n'],
    [codex, 'block is a text', 'mcp_servers = "SECRET"\n'],
    [goose, 'broken', 'a: "SECRET\nb: [\n'],
    [goose, 'unknown name', 'a: *SECRET\n'],
    [goose, 'two documents', 'a: SECRET\n---\nb: 1\n'],
    [goose, 'could not be disconnected', 'extensions: &SECRET\n'],
    [goose, 'no value', 'extensions: null # SECRET\n'],
    [goose, 'block is a list', 'extensions:\n  - SECRET\n'],
  ] as const

  for (const [client, title, raw] of cases) {
    test(`${client.id}: ${title}`, () => {
      let message = ''
      try {
        getEmitter(client).add(raw, 'Roo', http(PORT_A))
      } catch (err) {
        message = (err as Error).message
      }
      expect(message).toContain(client.displayName)
      expect(message).toContain('was not changed')
      expect(message).not.toContain('SECRET')
    })
  }
})

describe('settings on disk', () => {
  let dir = ''
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'keep-settings-'))
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  const connect = (agent: AgentId, configPath: string, url = PORT_A) =>
    link(join(dir, 'roo'), {
      server: { name: 'Roo', spec: http(url) },
      agent,
      configPath,
      allowOverwrite: true,
    })

  const files = [
    ['codex', TOML_FILES('mcp_servers')],
    ['goose', YAML_FILES('extensions')],
    ['opencode', JSON_FILES('mcp')],
    ['zed', JSON_FILES('context_servers')],
    ['vscode', JSON_FILES('servers')],
  ] as const

  for (const [agent, kinds] of files) {
    test(`${agent}: connect, move and disconnect give the same bytes`, async () => {
      for (const [title, raw] of Object.entries(kinds)) {
        const file = join(dir, `${title}.settings`)
        await writeFile(file, raw)
        const before = await readFile(file)
        await connect(agent, file)
        await connect(agent, file, PORT_B)
        expect(await readFile(file, 'utf8')).toContain(PORT_B)
        await disconnect(join(dir, 'roo'), { serverName: 'Roo', agent })
        expect((await readFile(file)).equals(before)).toBe(true)
      }
    })
  }

  for (const agent of ['codex', 'goose', 'opencode'] as const) {
    test(`${agent}: a UTF-16 file is left alone with a clear message`, async () => {
      const file = join(dir, 'settings')
      const bytes = Buffer.from('\uFEFFkey: 1\n', 'utf16le')
      await writeFile(file, bytes)
      await expect(connect(agent, file)).rejects.toThrow(
        /settings file of .+ was not changed: it is not UTF-8 text\. Save it as UTF-8 and try again\./,
      )
      expect((await readFile(file)).equals(bytes)).toBe(true)
    })
  }

  test('codex: a broken file is left alone and not quoted', async () => {
    const file = join(dir, 'config.toml')
    await writeFile(file, 'key = "SECRET\n')
    const error = await connect('codex', file).catch((err: Error) => err)
    expect(String(error)).toContain('Codex was not changed')
    expect(String(error)).not.toContain('SECRET')
    expect(await readFile(file, 'utf8')).toBe('key = "SECRET\n')
  })
})
