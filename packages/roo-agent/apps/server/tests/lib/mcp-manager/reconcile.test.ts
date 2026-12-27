/**
 * @license
 * Copyright 2025 BrowserOS
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { logger } from '../../../src/lib/logger'
import {
  installInto,
  reconcileUrl,
  resetMcpManagerForTesting,
  selfHealMcpLinks,
  setMcpManagerForTesting,
} from '../../../src/lib/mcp-manager'
import { callsOf, createStubMcpManager } from '../../_helpers/stub-mcp-manager'

let isolatedHome: string | undefined
mock.module('node:os', () => {
  const actual = require('node:os') as typeof import('node:os')
  return {
    ...actual,
    homedir: () => isolatedHome ?? actual.homedir(),
  }
})

async function withTempMcpEnv<T>(
  run: (paths: { claudeConfigPath: string }) => Promise<T>,
): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'mcp-manager-reconcile-'))
  const previous = {
    ROO_DIR: process.env.ROO_DIR,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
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
    process.env.XDG_CONFIG_HOME = join(homeDir, '.config')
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
  XDG_CONFIG_HOME?: string
}): void {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
}

function linkUrls(stub: ReturnType<typeof createStubMcpManager>): {
  agents: string[]
  urls: string[]
} {
  const calls = callsOf(stub, 'link') as Array<{
    server: { spec: { url?: string } }
    agent: string
  }>
  return {
    agents: calls.map((c) => c.agent),
    urls: calls.map((c) => c.server.spec.url ?? ''),
  }
}

beforeEach(() => {
  resetMcpManagerForTesting()
})

afterEach(() => {
  resetMcpManagerForTesting()
})

describe('reconcileUrl', () => {
  it('returns noop when nothing is linked', async () => {
    const stub = createStubMcpManager()
    setMcpManagerForTesting(stub)

    const result = await reconcileUrl({
      currentUrl: 'http://127.0.0.1:9100/mcp',
    })

    expect(result).toEqual({ action: 'noop', affectedAgents: [] })
    expect(callsOf(stub, 'link')).toHaveLength(0)
  })

  it('re-links every present curated agent to the current url', async () => {
    const stub = createStubMcpManager()
    stub.seedServer(
      'roo',
      { transport: 'http', url: 'http://127.0.0.1:9100/mcp' },
      [{ agent: 'claude-code' }, { agent: 'cursor' }],
    )
    setMcpManagerForTesting(stub)

    const result = await reconcileUrl({
      currentUrl: 'http://127.0.0.1:9105/mcp',
    })

    expect(result.action).toBe('updated')
    expect(result.affectedAgents.sort()).toEqual(['claude-code', 'cursor'])
    const { agents, urls } = linkUrls(stub)
    expect(agents.sort()).toEqual(['claude-code', 'cursor'])
    expect(new Set(urls)).toEqual(new Set(['http://127.0.0.1:9105/mcp']))
  })

  it('heals a stale entry even when the shared manifest url already matches (masking regression)', async () => {
    // The manifest spec reads the current url, but one agent's config
    // could still be stale from a prior partial-write failure. Reconcile
    // must NOT short-circuit on the shared manifest url; it relinks
    // every present entry so the stale one is repaired.
    const stub = createStubMcpManager()
    stub.seedServer(
      'roo',
      { transport: 'http', url: 'http://127.0.0.1:9105/mcp' },
      [{ agent: 'claude-code' }],
    )
    setMcpManagerForTesting(stub)

    const result = await reconcileUrl({
      currentUrl: 'http://127.0.0.1:9105/mcp',
    })

    expect(result.affectedAgents).toEqual(['claude-code'])
    expect(linkUrls(stub).urls).toEqual(['http://127.0.0.1:9105/mcp'])
  })

  it('leaves user-removed (drifted) entries alone so they are not resurrected', async () => {
    const stub = createStubMcpManager({
      rescanDriftedAgents: new Set(['cursor']),
    })
    stub.seedServer(
      'roo',
      { transport: 'http', url: 'http://127.0.0.1:9100/mcp' },
      [{ agent: 'claude-code' }, { agent: 'cursor' }],
    )
    setMcpManagerForTesting(stub)

    const result = await reconcileUrl({
      currentUrl: 'http://127.0.0.1:9105/mcp',
    })

    expect(result.affectedAgents).toEqual(['claude-code'])
    expect(linkUrls(stub).agents).toEqual(['claude-code'])
  })

  it('does not touch non-curated agents (cleanup owns those)', async () => {
    const stub = createStubMcpManager()
    stub.seedServer(
      'roo',
      { transport: 'http', url: 'http://127.0.0.1:9100/mcp' },
      [{ agent: 'claude-code' }, { agent: 'gemini' }],
    )
    setMcpManagerForTesting(stub)

    const result = await reconcileUrl({
      currentUrl: 'http://127.0.0.1:9105/mcp',
    })

    expect(result.affectedAgents).toEqual(['claude-code'])
    expect(linkUrls(stub).agents).toEqual(['claude-code'])
  })

  it('keeps the claude-code http type field after URL drift', async () => {
    await withTempMcpEnv(async ({ claudeConfigPath }) => {
      await writeFile(claudeConfigPath, '{"mcpServers":{}}\n', 'utf8')
      await installInto('claude-code', 'http://127.0.0.1:9100/mcp')

      expect(
        JSON.parse(await readFile(claudeConfigPath, 'utf8')).mcpServers.roo,
      ).toEqual({
        url: 'http://127.0.0.1:9100/mcp',
        type: 'http',
      })

      resetMcpManagerForTesting()
      const result = await reconcileUrl({
        currentUrl: 'http://127.0.0.1:9105/mcp',
      })

      expect(result).toEqual({
        action: 'updated',
        affectedAgents: ['claude-code'],
      })
      expect(
        JSON.parse(await readFile(claudeConfigPath, 'utf8')).mcpServers.roo,
      ).toEqual({
        url: 'http://127.0.0.1:9105/mcp',
        type: 'http',
      })
    })
  })

  it('warn-logs a per-agent failure without aborting the rest of the reconcile', async () => {
    const stub = createStubMcpManager({
      linkThrowsByAgent: new Set(['cursor']),
    })
    stub.seedServer(
      'roo',
      { transport: 'http', url: 'http://127.0.0.1:9100/mcp' },
      [{ agent: 'claude-code' }, { agent: 'cursor' }],
    )
    setMcpManagerForTesting(stub)

    const result = await reconcileUrl({
      currentUrl: 'http://127.0.0.1:9105/mcp',
    })

    expect(result.action).toBe('updated')
    expect(result.affectedAgents).toEqual(['claude-code'])
  })
})

describe('selfHealMcpLinks', () => {
  it('cleans up non-curated links and then repairs curated urls', async () => {
    const stub = createStubMcpManager()
    stub.seedServer(
      'roo',
      { transport: 'http', url: 'http://127.0.0.1:9100/mcp' },
      [{ agent: 'claude-code' }, { agent: 'gemini' }],
    )
    setMcpManagerForTesting(stub)

    const result = await selfHealMcpLinks({
      currentUrl: 'http://127.0.0.1:9105/mcp',
    })

    // gemini disconnected by cleanup...
    const disconnects = callsOf(stub, 'disconnect') as Array<{ agent: string }>
    expect(disconnects.some((d) => d.agent === 'gemini')).toBe(true)
    expect(disconnects.some((d) => d.agent === 'claude-code')).toBe(false)
    // ...claude-code relinked by reconcile.
    expect(result.affectedAgents).toEqual(['claude-code'])
    expect(linkUrls(stub).agents).toEqual(['claude-code'])
  })

  it.each(['damaged', 'in UTF-16', 'locked'])(
    'repairs the other agents when one config is %s',
    async (problem) => {
      if (problem === 'locked' && process.platform === 'win32') return
      await withTempMcpEnv(async ({ claudeConfigPath }) => {
        const codexDir = join(process.env.HOME as string, '.codex')
        const codexConfig = join(codexDir, 'config.toml')
        await mkdir(codexDir)
        await writeFile(codexConfig, 'model = "fake"\n')
        await writeFile(claudeConfigPath, '{}')
        await installInto('codex', 'http://127.0.0.1:9100/mcp')
        await installInto('claude-code', 'http://127.0.0.1:9100/mcp')
        const connected = await readFile(codexConfig, 'utf8')
        const unreadable =
          problem === 'damaged'
            ? Buffer.from(`${connected}K = "FAKEKEY\n`)
            : Buffer.from(`\uFEFF${connected}K = "FAKEKEY"\n`, 'utf16le')
        if (problem === 'locked') await chmod(codexConfig, 0)
        else await writeFile(codexConfig, unreadable)

        const warn = spyOn(logger, 'warn').mockImplementation(() => {})
        const result = await selfHealMcpLinks({
          currentUrl: 'http://127.0.0.1:9105/mcp',
        })
        const logged = warn.mock.calls.map((call) => JSON.stringify(call))
        warn.mockRestore()

        expect(result.affectedAgents).toEqual(['claude-code'])
        expect(await readFile(claudeConfigPath, 'utf8')).toContain('9105')
        expect(logged).toHaveLength(1)
        expect(logged[0]).toContain('codex')
        expect(logged[0]).toContain(codexConfig)
        expect(logged[0]).not.toContain('FAKEKEY')
        if (problem !== 'locked') {
          expect((await readFile(codexConfig)).equals(unreadable)).toBe(true)
        }
      })
    },
  )

  it('repairs the file Roo was connected through, not a newer one', async () => {
    await withTempMcpEnv(async () => {
      const dir = join(process.env.HOME as string, '.config', 'opencode')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'opencode.jsonc'), '{}')
      await installInto('opencode', 'http://127.0.0.1:9100/mcp')
      expect(await readFile(join(dir, 'opencode.jsonc'), 'utf8')).toContain(
        '9100',
      )
      // OpenCode's catalog entry prefers this file once it is there.
      await writeFile(join(dir, 'opencode.json'), '{"model":"fake"}')

      const result = await selfHealMcpLinks({
        currentUrl: 'http://127.0.0.1:9105/mcp',
      })

      expect(result.affectedAgents).toEqual(['opencode'])
      expect(await readFile(join(dir, 'opencode.jsonc'), 'utf8')).toContain(
        '9105',
      )
      expect(await readFile(join(dir, 'opencode.json'), 'utf8')).toBe(
        '{"model":"fake"}',
      )
    })
  })

  it('still cleans up when no url is provided, skipping the reconcile', async () => {
    const stub = createStubMcpManager()
    stub.seedServer(
      'roo',
      { transport: 'http', url: 'http://127.0.0.1:9100/mcp' },
      [{ agent: 'claude-code' }, { agent: 'gemini' }],
    )
    setMcpManagerForTesting(stub)

    const result = await selfHealMcpLinks({})

    expect(result).toEqual({ action: 'noop', affectedAgents: [] })
    const disconnects = callsOf(stub, 'disconnect') as Array<{ agent: string }>
    expect(disconnects.some((d) => d.agent === 'gemini')).toBe(true)
    expect(callsOf(stub, 'link')).toHaveLength(0)
  })
})

describe('manifest writes are serialised', () => {
  it('an install racing the boot self-heal keeps every link record', async () => {
    const stub = createStubMcpManager()
    stub.seedServer(
      'roo',
      { transport: 'http', url: 'http://127.0.0.1:9100/mcp' },
      [{ agent: 'claude-code' }],
    )
    // Model the real manifest: one file that each verb reads, changes after
    // an await, and writes back whole. Track how many verbs overlap.
    let onDisk = new Set(['claude-code'])
    let active = 0
    let maxActive = 0
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5))
    const track =
      <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        active++
        maxActive = Math.max(maxActive, active)
        try {
          await tick()
          return await fn(...args)
        } finally {
          active--
        }
      }
    const baseLink = stub.link.bind(stub)
    stub.link = track(async (input: Parameters<typeof baseLink>[0]) => {
      const snapshot = new Set(onDisk)
      await tick()
      snapshot.add(input.agent)
      onDisk = snapshot
      return baseLink(input)
    })
    stub.unlink = track(stub.unlink.bind(stub))
    stub.disconnect = track(stub.disconnect.bind(stub))
    stub.rescan = track(stub.rescan.bind(stub))
    stub.listLinks = track(stub.listLinks.bind(stub))
    setMcpManagerForTesting(stub)

    await Promise.all([
      selfHealMcpLinks({ currentUrl: 'http://127.0.0.1:9105/mcp' }),
      installInto('cursor', 'http://127.0.0.1:9105/mcp'),
    ])

    expect(maxActive).toBe(1)
    expect([...onDisk].sort()).toEqual(['claude-code', 'cursor'])
  })
})
