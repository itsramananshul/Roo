/**
 * @license
 * Copyright 2025 BrowserOS
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  type AgentId,
  type AgentInfo,
  ConfigNotReadableError,
  ForeignEntryError,
  resolveAgentMcpConfigPath,
  ServerNotFoundError,
} from '@roo/agent-mcp-manager'
import {
  cleanupNonCuratedLinks,
  humaniseInstallError,
  installInto,
  listAgents,
  resetMcpManagerForTesting,
  selfHealMcpLinks,
  setMcpManagerForTesting,
  uninstallFrom,
} from '../../../src/lib/mcp-manager'
import { getMcpManager } from '../../../src/lib/mcp-manager/manager'
import { CURATED_AGENTS } from '../../../src/lib/mcp-manager/service'
import { callsOf, createStubMcpManager } from '../../_helpers/stub-mcp-manager'

let isolatedHome: string | undefined
mock.module('node:os', () => {
  const actual = require('node:os') as typeof import('node:os')
  return {
    ...actual,
    homedir: () => isolatedHome ?? actual.homedir(),
  }
})

let stubAgents: AgentInfo[] = []
const stubDetect = async (): Promise<AgentInfo[]> => stubAgents

function agent(
  id: AgentInfo['id'],
  displayName: string,
  installed: boolean,
): AgentInfo {
  return { id, displayName, installed, configPath: `/tmp/fake/${id}.json` }
}

async function withTempMcpEnv<T>(
  run: (paths: { claudeConfigPath: string }) => Promise<T>,
): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'mcp-manager-service-'))
  const previous = {
    ROO_DIR: process.env.ROO_DIR,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
  }
  const rooDir = join(root, 'roo')
  const claudeConfigDir = join(root, 'claude-config')
  const homeDir = join(root, 'home')
  const appDataDir = join(homeDir, 'AppData', 'Roaming')
  const localAppDataDir = join(homeDir, 'AppData', 'Local')
  const claudeConfigPath = join(claudeConfigDir, '.claude.json')
  try {
    await mkdir(claudeConfigDir, { recursive: true })
    await mkdir(homeDir, { recursive: true })
    await mkdir(appDataDir, { recursive: true })
    await mkdir(localAppDataDir, { recursive: true })
    process.env.ROO_DIR = rooDir
    process.env.CLAUDE_CONFIG_DIR = claudeConfigDir
    process.env.HOME = homeDir
    process.env.USERPROFILE = homeDir
    process.env.APPDATA = appDataDir
    process.env.LOCALAPPDATA = localAppDataDir
    isolatedHome = homeDir
    if (homedir() !== homeDir) {
      throw new Error(`Test home is not isolated: ${homedir()}`)
    }
    resetMcpManagerForTesting()
    return await run({ claudeConfigPath })
  } finally {
    resetMcpManagerForTesting()
    isolatedHome = undefined
    restoreEnv(previous)
    await rm(root, { recursive: true, force: true })
  }
}

function restoreEnv(previous: {
  ROO_DIR?: string
  CLAUDE_CONFIG_DIR?: string
  HOME?: string
  USERPROFILE?: string
  APPDATA?: string
  LOCALAPPDATA?: string
}): void {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
}

beforeEach(() => {
  resetMcpManagerForTesting()
  stubAgents = []
})

afterEach(() => {
  resetMcpManagerForTesting()
})

describe('listAgents', () => {
  it('surfaces installed curated agents with their link state', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-list-'))
    try {
      const configPath = join(dir, 'claude-code.json')
      await writeFile(
        configPath,
        '{"mcpServers":{"roo":{"type":"http","url":"http://127.0.0.1:9100/mcp"}}}',
      )
      stubAgents = [
        agent('claude-code', 'Claude Code', true),
        agent('cursor', 'Cursor', true),
      ]
      const stub = createStubMcpManager()
      stub.seedServer(
        'roo',
        { transport: 'http', url: 'http://127.0.0.1:9100/mcp' },
        [{ agent: 'claude-code', configPath }],
      )
      setMcpManagerForTesting(stub)

      const rows = await listAgents({ detect: stubDetect })
      expect(rows.find((r) => r.id === 'claude-code')).toMatchObject({
        installed: true,
        linked: true,
      })
      expect(rows.find((r) => r.id === 'cursor')).toMatchObject({
        installed: true,
        linked: false,
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('omits curated agents that are neither installed nor linked', async () => {
    stubAgents = [
      agent('claude-code', 'Claude Code', true),
      agent('cursor', 'Cursor', false),
    ]
    const stub = createStubMcpManager()
    setMcpManagerForTesting(stub)

    const rows = await listAgents({ detect: stubDetect })
    expect(rows.map((r) => r.id)).toEqual(['claude-code'])
  })

  it('does not surface non-curated agents even when detected on disk', async () => {
    // Gemini CLI and Claude Desktop are supported by the upstream
    // catalog but deliberately excluded from the one-click set. The
    // curated allow-list is what keeps them out of the panel.
    stubAgents = [
      agent('claude-code', 'Claude Code', true),
      agent('gemini', 'Gemini CLI', true),
      agent('claude-desktop', 'Claude Desktop', true),
    ]
    const stub = createStubMcpManager()
    setMcpManagerForTesting(stub)

    const rows = await listAgents({ detect: stubDetect })
    expect(rows.map((r) => r.id)).toEqual(['claude-code'])
  })

  it('counts codex as linked when wired up under the stdio server name', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-list-'))
    try {
      const configPath = join(dir, 'config.toml')
      await writeFile(configPath, '[mcp_servers.roo-stdio]\ncommand = "npx"\n')
      stubAgents = [agent('codex', 'Codex', true)]
      const stub = createStubMcpManager()
      stub.seedServer(
        'roo-stdio',
        { transport: 'stdio', command: 'npx', args: ['mcp-remote', 'x'] },
        [{ agent: 'codex', configPath }],
      )
      setMcpManagerForTesting(stub)

      const rows = await listAgents({ detect: stubDetect })
      expect(rows.find((r) => r.id === 'codex')?.linked).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('ignores manifest links under server names Roo does not manage', async () => {
    stubAgents = [agent('claude-code', 'Claude Code', true)]
    const stub = createStubMcpManager()
    stub.seedServer(
      'some-other-server',
      { transport: 'http', url: 'http://127.0.0.1:9100/mcp' },
      [{ agent: 'claude-code' }],
    )
    setMcpManagerForTesting(stub)

    const rows = await listAgents({ detect: stubDetect })
    expect(rows.find((r) => r.id === 'claude-code')?.linked).toBe(false)
  })

  it('treats an existing entry in the linked config as installed even when disk detection says otherwise', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-list-'))
    try {
      const configPath = join(dir, 'claude-code.json')
      await writeFile(
        configPath,
        JSON.stringify({
          mcpServers: {
            roo: { type: 'http', url: 'http://127.0.0.1:9100/mcp' },
          },
        }),
      )
      stubAgents = [agent('claude-code', 'Claude Code', false)]
      const stub = createStubMcpManager()
      stub.seedServer(
        'roo',
        { transport: 'http', url: 'http://127.0.0.1:9100/mcp' },
        [{ agent: 'claude-code', configPath }],
      )
      setMcpManagerForTesting(stub)

      const rows = await listAgents({ detect: stubDetect })
      expect(rows.find((r) => r.id === 'claude-code')).toMatchObject({
        installed: true,
        linked: true,
        configPath,
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reports not linked after the entry was removed from the config file', async () => {
    await withTempMcpEnv(async ({ claudeConfigPath }) => {
      await writeFile(claudeConfigPath, '{}\n')
      await installInto('claude-code', 'http://127.0.0.1:9100/mcp')
      await writeFile(claudeConfigPath, '{"projects":{},"mcpServers":{}}\n')
      stubAgents = [agent('claude-code', 'Claude Code', true)]
      const rows = await listAgents({ detect: stubDetect })
      expect(rows.find((r) => r.id === 'claude-code')).toMatchObject({
        installed: true,
        linked: false,
      })
    })
  })

  it('does not list a linked app once its config file and app are gone', async () => {
    await withTempMcpEnv(async ({ claudeConfigPath }) => {
      await writeFile(claudeConfigPath, '{}\n')
      await installInto('claude-code', 'http://127.0.0.1:9100/mcp')
      await rm(claudeConfigPath)
      const rows = await listAgents({ detect: async () => [] })
      expect(rows).toEqual([])
    })
  })

  it('shows connected for a working entry added by hand without a manifest link', async () => {
    await withTempMcpEnv(async ({ claudeConfigPath }) => {
      await writeFile(
        claudeConfigPath,
        '{"mcpServers":{"roo":{"type":"http","url":"http://127.0.0.1:9100/mcp"}}}\n',
      )
      const rows = await listAgents({
        detect: async () => [
          {
            id: 'claude-code',
            displayName: 'Claude Code',
            installed: true,
            configPath: claudeConfigPath,
          },
        ],
      })
      expect(rows.find((r) => r.id === 'claude-code')).toMatchObject({
        installed: true,
        linked: true,
      })
    })
  })

  it('disconnects a working entry added by hand without a manifest link', async () => {
    await withTempMcpEnv(async ({ claudeConfigPath }) => {
      const original =
        '{"mcpServers":{"roo":{"type":"http","url":"http://127.0.0.1:9100/mcp"}}}\n'
      await writeFile(claudeConfigPath, original)
      const detected = async () => [
        {
          id: 'claude-code' as const,
          displayName: 'Claude Code',
          installed: true,
          configPath: claudeConfigPath,
        },
      ]
      const before = await listAgents({ detect: detected })
      expect(before.find((r) => r.id === 'claude-code')?.linked).toBe(true)
      expect((await uninstallFrom('claude-code')).success).toBe(true)
      expect(await readFile(claudeConfigPath, 'utf8')).not.toContain('"roo"')
      const after = await listAgents({ detect: detected })
      expect(after.find((r) => r.id === 'claude-code')?.linked).toBe(false)
    })
  })

  it('skips a config that cannot be parsed without breaking the list', async () => {
    await withTempMcpEnv(async ({ claudeConfigPath }) => {
      await writeFile(claudeConfigPath, '{ "mcpServers": ')
      const rows = await listAgents({
        detect: async () => [
          {
            id: 'claude-code',
            displayName: 'Claude Code',
            installed: true,
            configPath: claudeConfigPath,
          },
        ],
      })
      expect(rows.find((r) => r.id === 'claude-code')).toMatchObject({
        installed: true,
        linked: false,
      })
    })
  })
})

describe('a config that was cut off', () => {
  it('is left as it is, with a plain message', async () => {
    await withTempMcpEnv(async ({ claudeConfigPath }) => {
      await writeFile(claudeConfigPath, '{}')
      await installInto('claude-code', 'http://127.0.0.1:9100/mcp')
      const whole = await readFile(claudeConfigPath, 'utf8')
      const cutOff = `${whole.trimEnd().slice(0, -1)},"env":{"K":"FAKEKEY`
      await writeFile(claudeConfigPath, cutOff)
      for (const action of [
        () => installInto('claude-code', 'http://127.0.0.1:9105/mcp'),
        () => uninstallFrom('claude-code'),
      ]) {
        const { message, status } = humaniseInstallError(
          await action().catch((err: unknown) => err),
        )
        expect(status).toBe(409)
        expect(message).toContain(`${claudeConfigPath} is damaged at line`)
        expect(message).not.toContain('FAKEKEY')
        expect(await readFile(claudeConfigPath, 'utf8')).toBe(cutOff)
      }
    })
  })
})

describe('humaniseInstallError', () => {
  it('passes on that Roo cannot change a valid config', () => {
    const error = new ConfigNotReadableError('/fake/config.toml', {
      line: 2,
      kind: 'has a mixed list',
    })
    expect(humaniseInstallError(error)).toEqual({
      message: error.message,
      status: 409,
    })
  })

  it('says another program is using a locked settings file', () => {
    for (const code of ['EBUSY', 'EACCES', 'EPERM']) {
      const error = Object.assign(
        new Error(`${code}: resource busy or locked, open C:\\config.json`),
        { code },
      )
      expect(humaniseInstallError(error)).toEqual({
        message:
          'Another program is using the settings file. Close it or wait a moment, then try again.',
        status: 409,
      })
    }
  })
})

describe('installInto', () => {
  it('links the roo http entry for claude-code in a single call', async () => {
    const stub = createStubMcpManager()
    setMcpManagerForTesting(stub)

    const result = await installInto('claude-code', 'http://127.0.0.1:9100/mcp')
    expect(result.success).toBe(true)
    const linkCalls = callsOf(stub, 'link') as Array<{
      server: { name: string; spec: unknown }
      agent: string
    }>
    expect(linkCalls).toHaveLength(1)
    expect(linkCalls[0].server.name).toBe('roo')
    expect(linkCalls[0].server.spec).toEqual({
      transport: 'http',
      url: 'http://127.0.0.1:9100/mcp',
    })
    expect(linkCalls[0].agent).toBe('claude-code')
  })

  it('writes the claude-code system-scope http type field via the catalog', async () => {
    // agent-mcp-manager 0.0.4 emits the explicit `type: "http"` tag
    // for Claude Code HTTP entries at the catalog layer, so no
    // post-write fixup is needed. This locks that behaviour in.
    await withTempMcpEnv(async ({ claudeConfigPath }) => {
      await writeFile(claudeConfigPath, '{"mcpServers":{}}\n', 'utf8')

      const result = await installInto(
        'claude-code',
        'http://127.0.0.1:9100/mcp',
      )

      expect(result.success).toBe(true)
      const config = JSON.parse(await readFile(claudeConfigPath, 'utf8'))
      expect(config.mcpServers.roo).toEqual({
        url: 'http://127.0.0.1:9100/mcp',
        type: 'http',
      })
    })
  })

  it('uses an http spec under the http server name for codex', async () => {
    // Codex speaks streamable-HTTP MCP, so planFor hits the http
    // branch and no stdio bridge is needed.
    const stub = createStubMcpManager()
    setMcpManagerForTesting(stub)

    const result = await installInto('codex', 'http://127.0.0.1:9100/mcp')
    expect(result.success).toBe(true)
    const linkCalls = callsOf(stub, 'link') as Array<{
      server: { name: string; spec: unknown }
      agent: string
    }>
    expect(linkCalls).toHaveLength(1)
    expect(linkCalls[0].server.name).toBe('roo')
    expect(linkCalls[0].server.spec).toEqual({
      transport: 'http',
      url: 'http://127.0.0.1:9100/mcp',
    })
    expect(linkCalls[0].agent).toBe('codex')
  })

  it('connects and disconnects codex with a mixed-type inline list', async () => {
    await withTempMcpEnv(async ({ claudeConfigPath }) => {
      const home = join(dirname(dirname(claudeConfigPath)), 'home')
      const codexDir = join(home, '.codex')
      await mkdir(codexDir, { recursive: true })
      const file = join(codexDir, 'config.toml')
      const original =
        '[mcp_servers.other]\ncommand = "node"\nenv_vars = ["LOCAL_TOKEN", { name = "REMOTE_TOKEN", source = "remote" }]\n'
      await writeFile(file, original)
      await installInto('codex', 'http://127.0.0.1:9100/mcp')
      const connected = await readFile(file, 'utf8')
      expect(connected).toContain(original.trim())
      expect(connected).toContain('url = "http://127.0.0.1:9100/mcp"')
      expect((await uninstallFrom('codex')).success).toBe(true)
      expect(await readFile(file, 'utf8')).toBe(original)
    })
  })

  it('uses a stdio mcp-remote spec under the stdio server name for claude-desktop', async () => {
    // Claude Desktop only accepts stdio MCP entries; the catalog flags
    // it stdio-only and planFor honours that even though it is not a
    // curated one-click surface.
    const stub = createStubMcpManager()
    setMcpManagerForTesting(stub)

    const result = await installInto(
      'claude-desktop',
      'http://127.0.0.1:9100/mcp',
    )
    expect(result.success).toBe(true)
    const linkCalls = callsOf(stub, 'link') as Array<{
      server: { name: string; spec: unknown }
      agent: string
    }>
    expect(linkCalls).toHaveLength(1)
    expect(linkCalls[0].server.name).toBe('roo-stdio')
    expect(linkCalls[0].server.spec).toEqual({
      transport: 'stdio',
      command: 'npx',
      args: ['mcp-remote', 'http://127.0.0.1:9100/mcp'],
    })
    expect(linkCalls[0].agent).toBe('claude-desktop')
  })

  it('sweeps the opposite server name before linking so an agent never ends up double-linked', async () => {
    const stub = createStubMcpManager()
    setMcpManagerForTesting(stub)

    const result = await installInto(
      'claude-desktop',
      'http://127.0.0.1:9100/mcp',
    )
    expect(result.success).toBe(true)
    const unlinkCalls = callsOf(stub, 'unlink') as Array<{
      serverName: string
      agent: string
    }>
    // The current HTTP name plus both legacy BrowserOS-era names are swept.
    expect(unlinkCalls.map((c) => c.serverName)).toEqual([
      'roo',
      'browseros',
      'browseros-stdio',
    ])
    for (const call of unlinkCalls) expect(call.agent).toBe('claude-desktop')
    const linkCalls = callsOf(stub, 'link') as Array<{
      server: { name: string }
    }>
    expect(linkCalls).toHaveLength(1)
    expect(linkCalls[0].server.name).toBe('roo-stdio')
  })

  it('rejects unsupported agent ids', async () => {
    const stub = createStubMcpManager()
    setMcpManagerForTesting(stub)
    await expect(
      installInto('not-a-real-agent', 'http://127.0.0.1:9100/mcp'),
    ).rejects.toMatchObject({ agent: 'not-a-real-agent' })
  })
})

describe('an entry that is there but switched off', () => {
  const URL = 'http://127.0.0.1:9100/mcp'
  const jsonEntry = (block: string, fields: string) =>
    `{\n  // mine\n  "${block}": {\n    "other": { "enabled": false, "disabled": true },\n    "roo": { ${fields}, "timeout":  5 } // roo\n  }\n}\n`
  const programs: [AgentId, off: string, on: string, raw: string][] = [
    [
      'codex',
      'enabled = false # off',
      'enabled = true # off',
      `# mine\n[mcp_servers.other]\nenabled = false\n\n[mcp_servers.roo]\nurl = "${URL}"\nenabled = false # off\n\n[mcp_servers.roo.tools.click]\nenabled = false\n`,
    ],
    [
      'opencode',
      '"enabled": false, "url"',
      '"enabled": true, "url"',
      jsonEntry('mcp', `"type": "remote", "enabled": false, "url": "${URL}"`),
    ],
    [
      'zed',
      '"enabled": false, "url"',
      '"enabled": true, "url"',
      jsonEntry('context_servers', `"enabled": false, "url": "${URL}"`),
    ],
    [
      'antigravity',
      '"disabled": true, "serverUrl"',
      '"disabled": false, "serverUrl"',
      jsonEntry('mcpServers', `"disabled": true, "serverUrl": "${URL}"`),
    ],
    // These three keep "off" outside the entry, but it may be there by hand.
    ...(
      [
        ['claude-code', 'mcpServers'],
        ['cursor', 'mcpServers'],
        ['vscode', 'servers'],
      ] as const
    ).map(([id, block]): [AgentId, string, string, string] => [
      id,
      '"disabled": true, "url"',
      '"disabled": false, "url"',
      jsonEntry(block, `"type": "http", "disabled": true, "url": "${URL}"`),
    ]),
  ]
  const names = ['HOME', 'USERPROFILE', 'APPDATA', 'XDG_CONFIG_HOME'] as const
  const before = new Map(names.map((name) => [name, process.env[name]]))

  afterEach(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  it('covers every program on the page', () => {
    expect(programs.map(([id]) => id).sort()).toEqual(
      [...CURATED_AGENTS].sort(),
    )
  })

  it.each(programs)(
    '%s: Connect switches it on, a start does not',
    async (id, off, on, raw) => {
      await withTempMcpEnv(async ({ claudeConfigPath }) => {
        const root = dirname(dirname(claudeConfigPath))
        for (const name of names) process.env[name] = join(root, 'home')
        const file = await resolveAgentMcpConfigPath(id)
        if (!file.startsWith(root)) throw new Error('not the test home')
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, raw)

        await installInto(id, URL)
        expect(await readFile(file, 'utf8')).toBe(raw.replace(off, on))

        await writeFile(file, raw)
        const next = 'http://127.0.0.1:9777/mcp'
        const result = await selfHealMcpLinks({ currentUrl: next })
        expect(result.affectedAgents).toEqual([id])
        expect(await readFile(file, 'utf8')).toBe(raw.replace(URL, next))
      })
    },
  )
})

describe('uninstallFrom', () => {
  it('disconnects both server names on uninstall and returns success', async () => {
    const stub = createStubMcpManager()
    setMcpManagerForTesting(stub)
    const out = await uninstallFrom('claude-code')
    expect(out.success).toBe(true)
    const disconnectCalls = callsOf(stub, 'disconnect') as Array<{
      serverName: string
      agent: string
    }>
    expect(disconnectCalls).toHaveLength(4)
    expect(disconnectCalls.map((c) => c.serverName).sort()).toEqual([
      'browseros',
      'browseros-stdio',
      'roo',
      'roo-stdio',
    ])
    for (const call of disconnectCalls) expect(call.agent).toBe('claude-code')
  })

  it('tolerates a missing manifest entry (ServerNotFoundError) while sweeping', async () => {
    const stub = createStubMcpManager({
      removeThrowsByServer: new Map([
        ['roo-stdio', new ServerNotFoundError('roo-stdio')],
      ]),
    })
    setMcpManagerForTesting(stub)
    const out = await uninstallFrom('codex')
    expect(out.success).toBe(true)
    expect(callsOf(stub, 'disconnect')).toHaveLength(4)
  })

  it('returns a human message on ForeignEntryError instead of throwing', async () => {
    const stub = createStubMcpManager({
      removeThrowsByServer: new Map([
        [
          'roo',
          new ForeignEntryError(
            'roo',
            'claude-code',
            '/tmp/fake/claude-code.json',
          ),
        ],
      ]),
    })
    setMcpManagerForTesting(stub)
    const out = await uninstallFrom('claude-code')
    expect(out.success).toBe(false)
    expect(out.message).toContain('user-edited')
  })
})

describe('cleanupNonCuratedLinks', () => {
  it('disconnects agents no longer in the curated surface and leaves curated ones', async () => {
    const stub = createStubMcpManager()
    stub.seedServer(
      'roo',
      { transport: 'http', url: 'http://127.0.0.1:9100/mcp' },
      [{ agent: 'claude-code' }, { agent: 'gemini' }],
    )
    stub.seedServer(
      'roo-stdio',
      { transport: 'stdio', command: 'npx', args: ['mcp-remote', 'x'] },
      [{ agent: 'claude-desktop' }],
    )
    setMcpManagerForTesting(stub)

    const removed = await cleanupNonCuratedLinks()
    expect(removed.sort()).toEqual(['claude-desktop', 'gemini'])

    const disconnects = callsOf(stub, 'disconnect') as Array<{ agent: string }>
    expect(disconnects.some((d) => d.agent === 'claude-code')).toBe(false)
    // Curated agent survives; the stale ones are gone from the manifest.
    const links = await stub.listLinks()
    expect((links as Array<{ agent: string }>).map((l) => l.agent)).toEqual([
      'claude-code',
    ])
  })

  it('is a no-op when only curated agents are linked', async () => {
    const stub = createStubMcpManager()
    stub.seedServer(
      'roo',
      { transport: 'http', url: 'http://127.0.0.1:9100/mcp' },
      [{ agent: 'claude-code' }, { agent: 'cursor' }],
    )
    setMcpManagerForTesting(stub)

    const removed = await cleanupNonCuratedLinks()
    expect(removed).toEqual([])
    expect(callsOf(stub, 'disconnect')).toHaveLength(0)
  })
})

describe.skipIf(process.platform === 'win32')(
  'an agent config on a drive that is not connected',
  () => {
    const url = 'http://127.0.0.1:9100/mcp'

    it('stays connected until the drive is back', async () => {
      await withTempMcpEnv(async ({ claudeConfigPath }) => {
        const drive = join(dirname(claudeConfigPath), 'drive')
        await mkdir(drive)
        await writeFile(join(drive, 'claude.json'), '{}')
        await symlink(join(drive, 'claude.json'), claudeConfigPath)
        await installInto('claude-code', url)
        await rename(drive, `${drive}-away`)

        const error = await uninstallFrom('claude-code').then(
          () => undefined,
          (err) => err,
        )
        const { message, status } = humaniseInstallError(error)
        expect(status).toBe(409)
        expect(message).toContain('connect it and try again')
        const rows = await listAgents({ detect: stubDetect })
        expect(rows.map((row) => [row.id, row.linked])).toEqual([
          ['claude-code', true],
        ])

        await rename(`${drive}-away`, drive)
        expect(await uninstallFrom('claude-code')).toEqual({ success: true })
        expect(await listAgents({ detect: stubDetect })).toEqual([])
      })
    })

    it('names the dead link when its folder is one', async () => {
      await withTempMcpEnv(async ({ claudeConfigPath }) => {
        const folder = dirname(claudeConfigPath)
        await rm(folder, { recursive: true })
        await symlink(`${folder}-away`, folder)
        const error = await installInto('claude-code', url).then(
          () => undefined,
          (err) => err,
        )
        const { message, status } = humaniseInstallError(error)
        expect(status).toBe(409)
        expect(message).toContain(`${folder} is a link to ${folder}-away`)
      })
    })

    it('does not hold up the clean-up at start, which tries it again', async () => {
      await withTempMcpEnv(async ({ claudeConfigPath }) => {
        const dir = dirname(claudeConfigPath)
        const drive = join(dir, 'drive')
        await mkdir(drive)
        await writeFile(join(drive, 'gemini.json'), '{}')
        await symlink(join(drive, 'gemini.json'), join(dir, 'gemini.json'))
        await writeFile(join(dir, 'windsurf.json'), '{}')
        const server = {
          name: 'roo',
          spec: { transport: 'http', url },
        } as const
        for (const agent of ['gemini', 'windsurf'] as const) {
          const configPath = join(dir, `${agent}.json`)
          await getMcpManager().link({ server, agent, configPath })
        }
        await rename(drive, `${drive}-away`)

        expect(await cleanupNonCuratedLinks()).toEqual(['windsurf'])
        expect(await cleanupNonCuratedLinks()).toEqual([])
        await rename(`${drive}-away`, drive)
        expect(await cleanupNonCuratedLinks()).toEqual(['gemini'])
        expect(
          await readFile(join(drive, 'gemini.json'), 'utf8'),
        ).not.toContain('roo')
      })
    })
  },
)
