import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AcpAgentDefinition } from '../../../../src/lib/agents/agent-types'
import { KNOWN_ACP_CLIS } from '../../../../src/lib/agents/discovery/known-acp-clis'
import {
  type DetectedCli,
  detectInstalledClis,
  findConfiguredAgent,
  findExecutable,
  helpAdvertises,
  parseVersion,
  runProbeCommand,
  type ScanEnvironment,
  scanAndAddAgents,
  shimSpawnTarget,
} from '../../../../src/lib/agents/discovery/scan-acp-clis'
import type { CreateAcpAgentInput } from '../../../../src/lib/agents/storage/acp-agent-store'

let root: string
let shellBin: string
let installerBin: string

function fakeCli(dir: string, name: string, script: string) {
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\n${script}\n`)
  chmodSync(path, 0o755)
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'acp-scan-'))
  shellBin = join(root, 'shell-bin')
  installerBin = join(root, 'installer bin')
  mkdirSync(shellBin)
  mkdirSync(installerBin)
  fakeCli(shellBin, 'claude', 'echo "2.1.0 (Claude Code)"')
  fakeCli(
    shellBin,
    'gemini',
    [
      'case "$1" in',
      '  --version) echo "0.9.0" ;;',
      '  --help) echo "Options:"; echo "  --experimental-acp  Start in ACP mode" ;;',
      'esac',
    ].join('\n'),
  )
  fakeCli(
    shellBin,
    'goose',
    [
      'case "$1" in',
      '  --version) echo "goose 1.0" ;;',
      '  --help) echo "Commands:"; echo "  session  Start a session" ;;',
      'esac',
    ].join('\n'),
  )
  // Found only in an installer directory the launcher's PATH lacks.
  fakeCli(
    installerBin,
    'opencode',
    [
      'case "$1" in',
      '  --version) echo "\u001b[1mopencode v2.0\u001b[0m" ;;',
      '  --help) echo "Commands:"; echo "  acp   Start an ACP server" ;;',
      'esac',
    ].join('\n'),
  )
  // Present but not executable: must be ignored.
  writeFileSync(join(shellBin, 'codex'), 'not a program')
  chmodSync(join(shellBin, 'codex'), 0o644)
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

function environment(): ScanEnvironment {
  return {
    searchPath: `${shellBin}:${installerBin}`,
    launchPath: shellBin,
    platform: 'linux',
    env: { PATH: `${shellBin}:/usr/bin:/bin` },
  }
}

function agent(
  overrides: Partial<AcpAgentDefinition> & Pick<AcpAgentDefinition, 'type'>,
): AcpAgentDefinition {
  return {
    id: crypto.randomUUID(),
    name: 'Agent',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function knownCli(kind: string) {
  const cli = KNOWN_ACP_CLIS.find((entry) => entry.kind === kind)
  if (!cli) throw new Error(`No catalog entry for ${kind}`)
  return cli
}

class MemoryStore {
  agents: AcpAgentDefinition[] = []
  failFor = new Set<string>()
  async list() {
    return [...this.agents]
  }
  async create(input: CreateAcpAgentInput) {
    if (this.failFor.has(input.name)) throw new Error('disk full')
    const created = agent({ ...input })
    this.agents.push(created)
    return created
  }
}

describe('findExecutable', () => {
  it('finds executables on the PATH and skips non-executable files', () => {
    const search = `${shellBin}:${installerBin}`
    expect(findExecutable('claude', search, 'linux')).toBe(
      join(shellBin, 'claude'),
    )
    expect(findExecutable('opencode', search, 'linux')).toBe(
      join(installerBin, 'opencode'),
    )
    expect(findExecutable('codex', search, 'linux')).toBeNull()
    expect(findExecutable('kimi', search, 'linux')).toBeNull()
  })
})

describe('shimSpawnTarget', () => {
  it('quotes a Windows .cmd shim under a folder with a space for cmd.exe', () => {
    const shim = 'C:\\Users\\John Smith\\AppData\\Roaming\\npm\\gemini.cmd'
    expect(shimSpawnTarget(shim, 'win32')).toEqual({
      file: `"${shim}"`,
      shell: true,
    })
  })

  it('spawns executables directly', () => {
    expect(shimSpawnTarget('C:\\Tools\\goose.exe', 'win32')).toEqual({
      file: 'C:\\Tools\\goose.exe',
      shell: false,
    })
    expect(shimSpawnTarget('/usr/local/bin/gemini.cmd', 'darwin')).toEqual({
      file: '/usr/local/bin/gemini.cmd',
      shell: false,
    })
  })
})

describe.skipIf(process.platform === 'win32')('runProbeCommand', () => {
  it('returns after its timeout when a child process holds the output open', async () => {
    const started = Date.now()
    // sh is killed at the timeout; the sleep it started keeps stdout open.
    const result = await runProbeCommand(
      '/bin/sh',
      ['-c', 'sleep 30; echo late'],
      process.env,
    )
    expect(result.ok).toBe(false)
    expect(Date.now() - started).toBeLessThan(20_000)
  }, 25_000)
})

describe('helpAdvertises', () => {
  it('matches flags exactly and subcommands at line start', () => {
    const help = 'Options:\n  --experimental-acp  ACP\n  --acp-port N\n'
    expect(helpAdvertises(help, { kind: 'flag', flag: '--acp' })).toBe(false)
    expect(
      helpAdvertises(help, { kind: 'flag', flag: '--experimental-acp' }),
    ).toBe(true)
    expect(
      helpAdvertises('Commands:\n  acp  Start ACP\n', {
        kind: 'subcommand',
        name: 'acp',
      }),
    ).toBe(true)
    expect(
      helpAdvertises('Use acp for editors', {
        kind: 'subcommand',
        name: 'acp',
      }),
    ).toBe(false)
  })
})

describe('parseVersion', () => {
  it('takes the first line and strips ANSI escapes', () => {
    expect(
      parseVersion({
        ok: true,
        stdout: '\n\u001b[1mv1.2\u001b[0m\nmore',
        stderr: '',
      }),
    ).toBe('v1.2')
    expect(parseVersion({ ok: false, stdout: '', stderr: '' })).toBeNull()
  })
})

describe('detectInstalledClis', () => {
  it('detects CLIs on a fake PATH and picks the advertised ACP mode', async () => {
    const detected = await detectInstalledClis({ environment: environment() })
    const byKind = Object.fromEntries(detected.map((cli) => [cli.kind, cli]))

    expect(Object.keys(byKind).sort()).toEqual([
      'claude',
      'gemini',
      'goose',
      'opencode',
    ])
    expect(byKind.claude).toMatchObject({
      path: join(shellBin, 'claude'),
      version: '2.1.0 (Claude Code)',
      launch: { agentType: 'claude' },
    })
    expect(byKind.gemini?.launch).toEqual({
      agentType: 'custom',
      command: 'gemini --experimental-acp',
    })
    // Help lists no ACP mode: reported, never given a guessed command.
    expect(byKind.goose?.launch).toBeNull()
    expect(byKind.goose?.unavailableReason).toContain('no ACP mode')
    // Outside the launcher's PATH, so saved by (quoted) absolute path.
    expect(byKind.opencode).toMatchObject({
      version: 'opencode v2.0',
      launch: {
        agentType: 'custom',
        command: `"${join(installerBin, 'opencode')}" acp`,
      },
    })
  })
})

describe('findConfiguredAgent', () => {
  const claude = knownCli('claude')
  const codex = knownCli('codex')
  const opencode = knownCli('opencode')

  it.each([
    ['gemini', 'npx -y @google/gemini-cli --acp'],
    ['gemini', 'npx --yes @google/gemini-cli@latest --acp'],
    ['gemini', 'npx -p @google/gemini-cli gemini --acp'],
    ['gemini', 'C:\\nodejs\\npx.cmd -y @google/gemini-cli --acp'],
    ['gemini', 'npm exec --yes -- @google/gemini-cli --acp'],
    ['gemini', 'env GEMINI_MODEL=x gemini --acp'],
    ['gemini', 'GEMINI_MODEL=x gemini --acp'],
    ['gemini', '/usr/bin/env -u DEBUG A=1 npx @google/gemini-cli --acp'],
    ['opencode', 'npx -y opencode-ai acp'],
    ['opencode', 'bun x opencode-ai@1.19.6 acp'],
    ['qwen', 'npx -y @qwen-code/qwen-code --acp'],
    ['auggie', 'pnpm dlx @augmentcode/auggie --acp'],
    ['openclaw', 'bunx openclaw acp'],
    ['kimi', 'npx -y @moonshot-ai/kimi-code acp'],
    ['kimi', 'uvx kimi-cli --acp'],
    ['cursor', 'agent acp'],
    ['cursor', '/Users/me/.local/bin/agent acp'],
    ['hermes', 'hermes-acp'],
    ['hermes', "uvx --from 'hermes-agent[acp]' hermes-acp"],
  ])('finds %s in the saved command %s', (kind, command) => {
    const agents = [agent({ type: 'custom', customConfig: { command } })]
    const matches = KNOWN_ACP_CLIS.filter((cli) =>
      findConfiguredAgent(cli, agents),
    )
    expect(matches.map((cli) => cli.kind)).toEqual([kind])
  })

  it.each([
    'npx -y pi-acp',
    'npx -y @someone/gemini --acp',
    'npx -y my-proxy --agent gemini',
    'env AGENT=gemini my-wrapper --acp',
    'env',
    'npx -y',
    'npm run gemini',
    'agent --stdio',
    'my-wrapper "unterminated',
  ])('does not take the saved command %s for a known CLI', (command) => {
    const agents = [agent({ type: 'custom', customConfig: { command } })]
    const matches = KNOWN_ACP_CLIS.filter((cli) =>
      findConfiguredAgent(cli, agents),
    )
    expect(matches).toEqual([])
  })

  it('matches built-ins by type, custom agents by program, adapter or icon', () => {
    expect(
      findConfiguredAgent(claude, [agent({ type: 'claude' })]),
    ).toBeTruthy()
    expect(findConfiguredAgent(claude, [agent({ type: 'codex' })])).toBeFalsy()
    expect(
      findConfiguredAgent(codex, [
        agent({
          type: 'custom',
          customConfig: { command: 'npx -y @agentclientprotocol/codex-acp@^1' },
        }),
      ]),
    ).toBeTruthy()
    expect(
      findConfiguredAgent(opencode, [
        agent({
          type: 'custom',
          customConfig: { command: '/Users/me/.opencode/bin/opencode acp' },
        }),
      ]),
    ).toBeTruthy()
    expect(
      findConfiguredAgent(opencode, [
        agent({
          type: 'custom',
          customConfig: { command: 'my-wrapper --stdio', icon: 'opencode' },
        }),
      ]),
    ).toBeTruthy()
    expect(
      findConfiguredAgent(opencode, [
        agent({ type: 'custom', customConfig: { command: 'gemini --acp' } }),
      ]),
    ).toBeFalsy()
  })
})

describe('scanAndAddAgents', () => {
  const detected: DetectedCli[] = [
    {
      kind: 'claude',
      name: 'Claude Code',
      path: '/bin/claude',
      version: '2.1',
      launch: { agentType: 'claude' },
    },
    {
      kind: 'gemini',
      name: 'Gemini CLI',
      path: '/bin/gemini',
      version: '0.9',
      launch: { agentType: 'custom', command: 'gemini --acp' },
    },
    {
      kind: 'goose',
      name: 'Goose',
      path: '/bin/goose',
      version: null,
      launch: null,
      unavailableReason: 'no ACP mode',
    },
  ]

  it('adds only unconfigured, launchable CLIs and never duplicates', async () => {
    const store = new MemoryStore()
    const existing = agent({
      type: 'claude',
      name: 'My Claude',
      modelId: 'opus',
    })
    store.agents.push(existing)

    const first = await scanAndAddAgents({
      store,
      detect: async () => detected,
    })
    expect(first.found).toEqual([
      expect.objectContaining({
        kind: 'claude',
        alreadyConfigured: true,
        configuredAgentId: existing.id,
      }),
      expect.objectContaining({
        kind: 'gemini',
        alreadyConfigured: false,
        acpCommand: 'gemini --acp',
      }),
      expect.objectContaining({
        kind: 'goose',
        alreadyConfigured: false,
        unavailableReason: 'no ACP mode',
      }),
    ])
    expect(first.added).toEqual([
      expect.objectContaining({
        kind: 'gemini',
        name: 'Gemini CLI',
        type: 'custom',
      }),
    ])
    expect(store.agents[1]?.customConfig).toEqual({
      command: 'gemini --acp',
      icon: 'gemini',
    })
    // The existing agent is untouched.
    expect(store.agents[0]).toEqual(existing)

    const second = await scanAndAddAgents({
      store,
      detect: async () => detected,
    })
    expect(second.added).toEqual([])
    expect(second.found.find((item) => item.kind === 'gemini')).toMatchObject({
      alreadyConfigured: true,
    })
    expect(store.agents).toHaveLength(2)
  })

  it.each([
    'npx -y @google/gemini-cli --acp',
    'env GEMINI_MODEL=x gemini --acp',
  ])('adds no second agent beside one saved as %s', async (command) => {
    const store = new MemoryStore()
    const existing = agent({ type: 'custom', customConfig: { command } })
    store.agents.push(existing)
    const result = await scanAndAddAgents({
      store,
      detect: async () => detected.filter((cli) => cli.kind === 'gemini'),
    })
    expect(result.found[0]).toMatchObject({
      alreadyConfigured: true,
      configuredAgentId: existing.id,
    })
    expect(result.added).toEqual([])
    expect(store.agents).toEqual([existing])
  })

  it('reports a failed create and keeps going', async () => {
    const store = new MemoryStore()
    store.failFor.add('Claude Code')
    const result = await scanAndAddAgents({
      store,
      detect: async () => detected,
    })
    expect(result.failed).toEqual([
      { kind: 'claude', name: 'Claude Code', error: 'disk full' },
    ])
    expect(result.added.map((item) => item.kind)).toEqual(['gemini'])
  })
})
